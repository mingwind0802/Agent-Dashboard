import { createHash, randomBytes } from 'node:crypto'
import { redact } from './history.mjs'

const uid = () => randomBytes(6).toString('hex')
const quote = (s, limit) => {
  const text = redact(s).trim()
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.64)
  return text.slice(0, head) + '\n…（中间已省略）…\n' + text.slice(head - limit + 18)
}
const questionText = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000)
    throw Error('请输入不超过 2000 字的问题。')
  return redact(value.trim())
}
const context = (turns) => {
  let budget = 3600
  const result = []
  for (const turn of turns.slice(-10).reverse()) {
    if (budget < 120) break
    const text = quote(turn.text, Math.min(budget, 1600))
    if (!text) continue
    result.unshift({ role: turn.role === 'user' ? 'user' : 'assistant', text })
    budget -= text.length
  }
  return result
}

// Keep follow-up questions out of the dispatch parser, including commands in
// quoted text. Side exchanges are not rows of the searchable CLI history.
export class ReplyThreads {
  constructor({ db, sql, manager, save }) {
    Object.assign(this, { db, sql, manager, save })
    sql.exec(`CREATE TABLE IF NOT EXISTS reply_round (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, origin TEXT NOT NULL,
      question TEXT NOT NULL, answer TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reply_origin ON reply_round(origin,seq);`)
    this.latest = sql.prepare('SELECT max(seq) AS seq FROM reply_round WHERE origin=?')
    this.rows = sql.prepare(
      'SELECT seq,question,answer,at FROM reply_round WHERE origin=? AND seq < ? ORDER BY seq DESC LIMIT 41',
    )
    this.pending = null
  }
  source(id) {
    const m = typeof id === 'string' && id && this.db.messages.find((m) => m.id === id)
    if (!m || m.role !== 'manager' || !m.text?.trim()) throw Error('找不到这条经理回复，请刷新。')
    return m
  }
  origin(m) {
    return createHash('sha256')
      .update(JSON.stringify([m.id, m.at, m.text]))
      .digest('hex')
  }
  counts() {
    const values = this.sql.prepare('SELECT origin,count(*) AS n FROM reply_round GROUP BY origin').all()
    if (!values.length) return {}
    const counts = new Map(values.map(({ origin, n }) => [origin, n]))
    return Object.fromEntries(
      this.db.messages
        .filter((m) => m.role === 'manager' && m.id)
        .map((m) => [m.id, counts.get(this.origin(m))])
        .filter(([, count]) => count),
    )
  }
  read({ id, before = Number.MAX_SAFE_INTEGER }) {
    const origin = this.origin(this.source(id))
    if (!Number.isSafeInteger(before) || before < 1) throw Error('无效的对话位置。')
    const rows = this.rows.all(origin, before)
    return {
      version: this.latest.get(origin).seq ?? 0,
      rounds: rows.slice(0, 40).reverse(),
      more: rows.length > 40,
    }
  }
  check(origin, version) {
    if (version !== (this.latest.get(origin).seq ?? 0))
      throw Error('这条侧边对话已在其他页面更新，请重新打开。')
  }
  clear({ id, version }) {
    const origin = this.origin(this.source(id))
    if (origin === this.pending) throw Error('请等当前回答完成后再清空。')
    this.check(origin, version)
    this.sql.prepare('DELETE FROM reply_round WHERE origin=?').run(origin)
    return this.read({ id })
  }
  async ask({ id, question, version }, main = false) {
    if (this.pending) throw Error('正在回答另一条追问，请稍后再试。')
    const m = this.source(id)
    const origin = this.origin(m)
    const text = questionText(question)
    let prior
    if (main) {
      prior = this.db.messages.slice(-11).filter((item) => item.id !== id)
    } else {
      this.check(origin, version)
      prior = this.read({ id })
        .rounds.slice(-5)
        .flatMap((r) => [
          { role: 'user', text: r.question },
          { role: 'assistant', text: r.answer },
        ])
    }
    this.pending = origin
    try {
      const result = await this.manager.askSide({
        source: { text: quote(m.text, 5000) },
        prior: context(prior),
        question: text,
      })
      if (typeof result !== 'string' || !result.trim() || result.length > 6000)
        throw Error('没有收到有效回答，请重试。')
      if (this.origin(this.source(id)) !== origin) throw Error('原回复已变更，请重新打开。')
      const answer = redact(result.trim())
      const at = new Date().toISOString()
      if (main) {
        const start = this.db.messages.length
        this.db.messages.push(
          { id: uid(), role: 'user', text, at, replyTo: id },
          { id: uid(), role: 'manager', text: answer, at },
        )
        try {
          this.save()
        } catch (error) {
          this.db.messages.splice(start, 2)
          throw error
        }
        return { ok: true }
      }
      this.check(origin, version)
      this.sql
        .prepare('INSERT INTO reply_round(origin,question,answer,at) VALUES (?,?,?,?)')
        .run(origin, text, answer, at)
      return this.read({ id })
    } finally {
      this.pending = null
    }
  }
}

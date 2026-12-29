import { Inventory } from './inventory.mjs'
import { buildTaskView } from './task-view.mjs'
import { projectHost } from './project-host.mjs'
import { contains, historyRefs, taskRefs } from './references.mjs'

// Cache only in process. Do not persist remote PTY snapshots or command output.
// One SSH connection per physical alias on each refresh, even with many projects.
const keyOf = (h) => (h.kind === 'wsl' ? 'wsl:' + h.alias : h.alias)
const supported = (h) => h.kind === 'ssh' || (h.kind === 'wsl' && h.alias === 'Ubuntu')
export class Fleet {
  constructor(db, inventory = new Inventory()) {
    this.db = db
    this.inventory = inventory
    this.byHost = new Map()
    this.pending = new Map()
    this.errors = new Map()
  }
  environments(alias) {
    return this.db.hosts.filter((h) => supported(h) && keyOf(h) === alias)
  }
  get rows() {
    const rows = []
    for (const [alias, group] of this.byHost) {
      const env = this.environments(alias)
      if (!env.length) continue
      for (const row of group) {
        const host = projectHost(env, row.path)
        rows.push({
          ...row,
          hostId: host.id,
          note: this.db.terminalNotes?.[alias + '/' + row.id] || '',
          stale: this.errors.has(alias),
        })
      }
    }
    return rows
  }
  async refresh(h, { fresh = false } = {}) {
    if (!supported(h)) return []
    const alias = keyOf(h)
    const pending = this.pending.get(alias)
    if (pending && (!fresh || pending.fresh)) return pending.job
    // A manual refresh supersedes an older poll. Neither a late response nor
    // a late network error may replace the newer snapshot.
    const request = { fresh }
    const current = () => this.pending.get(alias) === request
    const latest = () =>
      this.pending.get(alias)?.job ?? (this.errors.has(alias) ? [] : (this.byHost.get(alias) ?? []))
    request.job = this.inventory
      .list(h, { fresh })
      .then((rows) => {
        if (!current()) return latest()
        this.byHost.set(alias, rows)
        this.errors.delete(alias)
        return rows
      })
      .catch((e) => {
        if (!current()) return latest()
        this.errors.set(alias, e.message)
        return []
      })
      .finally(() => {
        if (current()) this.pending.delete(alias)
      })
    this.pending.set(alias, request)
    return request.job
  }
  prune() {
    for (const cache of [this.byHost, this.errors, this.pending])
      for (const alias of cache.keys()) if (!this.environments(alias).length) cache.delete(alias)
  }
  async poll(options) {
    this.prune()
    const targets = new Map(this.db.hosts.filter(supported).map((h) => [keyOf(h), h]))
    await Promise.all([...targets.values()].map((h) => this.refresh(h, options)))
  }
  async sessions(h, deck, options) {
    if (!supported(h)) return deck.list(h)
    const [, native] = await Promise.all([
      this.refresh(h, options),
      deck.list(h).catch((e) => {
        if (!this.byHost.has(keyOf(h))) throw e
        return []
      }),
    ])
    const hosts = this.environments(keyOf(h)).map((v) => v.id)
    return [...native, ...this.rows.filter((r) => hosts.includes(r.hostId))]
  }
  async directory(h, id, path) {
    if (
      !/^ext-[0-9]+-[0-9]+$/.test(id) ||
      !supported(h) ||
      !path?.startsWith('/') ||
      path.split('/').includes('..')
    )
      throw Error('终端目录无效')
    await this.refresh(h)
    const row = this.rows.find((r) => r.hostId === h.id && r.id === id)
    if (!row || row.stale || row.path !== path)
      throw Error('终端已关闭、连接异常或目录已改变，请刷新后重新选择。')
    return row.path
  }
}

// Only explicit groups in this inventory snapshot are user labels. Keep
// automatic titles and the original terminal/bridge records out of this map.
export function taskTerminals(db, terminals) {
  const groups = new Map()
  for (const node of buildTaskView({ db, terminals })) {
    if (!node.groupId) continue
    for (const t of node.terminals) {
      if (t.external)
        groups.set(JSON.stringify([t.hostId, t.id]), { groupId: node.groupId, groupTitle: node.title })
    }
  }
  return terminals.map(({ groupId, groupTitle, ...row }) => ({
    ...row,
    ...groups.get(JSON.stringify([row.hostId, row.id])),
  }))
}

export function taskGroupQuery(text, ctx, p) {
  if (
    p.taskId ||
    p.historyRef ||
    p.terminalId ||
    p.originalTerminal ||
    historyRefs(text).length ||
    taskRefs(text).length ||
    /\b(?:pts\/\d+|pid\s*[:：]?\s*\d+)\b/i.test(text)
  )
    return
  if (!/进度|进展|状态|情况|汇总|怎么样|在忙|在做|在干|卡住|阻塞|完成了吗|status|progress/i.test(text))
    return
  const groups = ctx.terminals.filter(
    (t) => t.groupId && t.groupTitle && contains(text, t.groupTitle),
  )
  // An overlapping shorter label must not broaden a request for a named group.
  if (groups.length)
    return new Set(
      groups
        .filter(
          (t) =>
            !groups.some(
              (other) =>
                other.groupTitle.length > t.groupTitle.length &&
                other.groupTitle.toLowerCase().includes(t.groupTitle.toLowerCase()),
            ),
        )
        .map((t) => t.groupId),
    )
}

export function matchingTerminals(text, ctx) {
  const lower = text.toLowerCase()
  const tty = lower.match(/\bpts\/\d+\b/)?.[0]
  const pid = lower.match(/\bpid\s*[:：]?\s*(\d+)/)?.[1]
  const group = (ctx.hosts || []).filter((h) =>
    [h.alias, h.name, ...(h.id === 'local' ? ['本机', '本地', 'wsl'] : [])].some(
      (name) => name && contains(text, name),
    ),
  )
  const rows = ctx.terminals || []
  if (ctx.groupQuery && !tty && !pid) return rows.filter((r) => ctx.groupQuery.has(r.groupId))
  const ordinary = /空闲|普通终端|普通会话|命令行|\b(?:idle|shell|bash|zsh)\b/i.test(text)
  const includeAll = /也|包括|包含|所有类型|一起|以及|和|\b(?:include|including|and)\b/i.test(text)
  const tools = []
  if (/\b(?:agy|antigravity)\b/i.test(text)) tools.push('antigravity')
  if (/\bcodex\b/i.test(text)) tools.push('codex')
  if (/\bopencode\b/i.test(text)) tools.push('opencode')
  const filtered = rows.filter((r) => {
    if (!tty && !pid) {
      if (r.stale || r.parentAgent) return false
      const basic = r.tool === 'shell' || r.status === 'idle'
      if (basic && !ordinary) return false
      if (!basic && ordinary && !includeAll && !tools.length) return false
    }
    if ((tty && r.tty !== tty) || (pid && r.pid !== Number(pid))) return false
    if (group.length && !group.some((h) => h.id === r.hostId)) return false
    if (!tty && tools.length && !tools.includes(r.tool)) return false
    return true
  })
  const named = filtered.filter((row) => row.note && contains(text, row.note))
  if (named.length) return named
  const project = filtered.filter((row) => {
    const name = row.path.split('/').pop()
    return name.length > 2 && contains(text, name)
  })
  return project.length ? project : filtered
}

export function terminalSummary(rows, hosts) {
  if (!rows.length) return '没有匹配的终端。请刷新会话列表，确认主机连接和终端状态。'
  const lines = rows.map((r) => {
    const host = hosts.find((h) => h.id === r.hostId)?.name || ''
    return [
      host,
      r.tty,
      'PID ' + r.pid,
      r.command,
      r.groupTitle,
      r.path.split('/').pop(),
      r.note,
      r.historyRef
        ? r.historyRef + ' · ' + r.historyCount + ' 条消息' + (r.bridgeReady ? ' · 可向原窗口派发' : '')
        : '',
      r.stale ? '连接中断，状态待更新' : r.status === 'idle' ? 'Shell 空闲' : '进程存在',
    ]
      .filter(Boolean)
      .join(' · ')
  })
  return (
    '匹配到 ' +
    rows.length +
    ' 个终端。\n' +
    lines.slice(0, 50).join('\n') +
    '\n进程仍在运行不代表任务已完成。可按历史编号或终端号询问进度。'
  )
}

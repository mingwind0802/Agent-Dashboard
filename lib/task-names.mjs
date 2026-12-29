import { createHash } from 'node:crypto'
import { continuationOnly, redact } from './history.mjs'
import { conversationTitle } from './task-view.mjs'

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const chinese = /\p{Script=Han}/u
const clean = (s, limit) =>
  redact(s)
    .replace(/[\s\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, limit)
const valid = (s) =>
  typeof s === 'string' &&
  s.length <= 40 &&
  chinese.test(s) &&
  !/[\p{Cc}\p{Cf}<>]|https?:\/\/|已隐藏|任务编号 T\d/iu.test(s) &&
  redact(s) === s
const excerpt = (s) =>
  !s || /^任务编号 T\d+，你是/.test(s) ? undefined : clean(s.replace(/^# 项目经理转交\s*/, ''), 180)

// Only decorate the disposable view. In particular, never set task.title,
// terminal.note or groupTitle to text produced by a model (routing inputs).
export class TaskNames {
  constructor({ db, manager, history, save }) {
    Object.assign(this, { db, manager, history, save })
    this.failures = new Map()
    this.empty = new Map()
  }

  collect(nodes, terminals) {
    const tasks = new Map(this.db.tasks.map((t) => [t.id, t]))
    const rows = new Map(terminals.filter((r) => r.historyRef).map((r) => [r.historyRef + '/' + r.id, r]))
    const jobs = new Map()
    const add = (node, key, input, apply, count) => {
      const cached = this.db.taskNames?.[key]
      if (cached) apply(cached)
      if (jobs.has(key)) jobs.get(key).nodes.push(node)
      else jobs.set(key, { nodes: [node], input, cached, count })
    }
    for (const node of nodes) {
      const task = tasks.get(node.taskId)
      // A watcher copies the terminal label into goal. Its bound thread
      // already supplies both names, including a summary of the actual work.
      const boundWatcher =
        task?.linked && node.terminals.some((child) => child.status === 'connected' && child.historyRef)
      const goal = task && !boundWatcher && !task.resumedRef && clean(task.goal || task.title, 360)
      if (goal) {
        const key = digest('task', task.id, task.created, task.hostId, goal)
        add(
          node,
          key,
          () => ({ goal }),
          (names) => {
            node.title = names.taskTitle
            for (const child of node.terminals)
              if (
                !child.historyRef ||
                ['规划会话', '执行会话', '已关联会话', '未命名会话'].includes(child.title)
              )
                child.title = names.sessionTitle
          },
        )
      }
      for (const child of node.terminals) {
        // These references come from Bridge.rows(), never from a copied
        // handoff or a same-directory guess. A resumed T can temporarily lack
        // a live row, in which case wait for its UUID to be verified again.
        if (child.status !== 'connected' || !child.historyRef) continue
        const row = rows.get(child.historyRef + '/' + (child.external ? child.id : child.inventoryId))
        if (
          !row?.conversationId ||
          row.stale ||
          row.parentAgent ||
          ['manager', 'internal', 'subagent'].includes(row.historySource)
        )
          continue
        const host = this.db.hosts.find((h) => h.id === row.hostId)
        if (!host || (child.external && child.hostId !== row.hostId)) continue
        const title = clean(conversationTitle(row.historyTitle), 110)
        const preserve = title.length <= 28 && chinese.test(title)
        const nameTask = !node.groupId && !row.note?.trim() && !goal
        if (!nameTask && (preserve || (!title && goal))) continue
        if (!title && !row.historyCount) continue
        // Invalidate earlier summaries of "continue" titles once, without
        // making ordinary message arrivals part of the cache key.
        const generic = continuationOnly(title)
        const key = digest(
          generic ? 'thread-topic' : 'thread',
          host.kind,
          host.alias,
          row.tool,
          row.conversationId,
          title,
        )
        add(
          node,
          key,
          () => {
            const info = nameTask || !title ? this.history.titleContext(row.historyRef) : {}
            const first = excerpt(info.first),
              latest = excerpt(info.latest)
            if (!first && !latest && (!title || generic)) return
            return { title: title || undefined, first, latest }
          },
          (names) => {
            if (nameTask) node.title = names.taskTitle
            child.title = preserve ? title : names.sessionTitle
          },
          row.historyCount,
        )
      }
    }
    return jobs
  }

  // Shared across tabs. A stable original title or task goal is named once,
  // regardless of polling frequency, TTY changes or new assistant messages.
  decorate(nodes, terminals, { busy = false, refresh = '' } = {}) {
    const jobs = this.collect(nodes, terminals)
    const enabled = !this.manager.disabled && this.db.settings.autoTitles !== false
    if (!enabled) return {}
    const missing = []
    let failed = false
    for (const map of [this.empty, this.failures])
      for (const key of map.keys()) if (!jobs.has(key)) map.delete(key)
    for (const [key, job] of jobs) {
      if (this.empty.has(key) && this.empty.get(key) === job.count) continue
      for (const node of job.nodes) node.canRename = true
      if (refresh) {
        if (!job.nodes.some((node) => node.id === refresh)) continue
      } else {
        const failure = this.failures.get(key)
        if (failure) failed = true
        // A temporary local label is useful during an outage, but it must
        // not prevent Terra from supplying the requested summary.
        if (job.cached && !job.cached.provisional) continue
        if (failure && Date.now() < failure.retry) continue
      }
      if (!busy && !this.pending && missing.length < 8) {
        try {
          const data = job.input()
          if (data) missing.push([key, data])
          else this.empty.set(key, job.count)
        } catch {
          failed = true
          this.failures.set(key, { retry: Date.now() + 60000 })
        }
      }
    }
    if (refresh && (busy || this.pending)) throw Error('正在处理请求，请稍后再试。')
    if (refresh && !missing.length) throw Error('该任务已变化，请刷新。')
    if (missing.length) {
      this.pending = this.generate(missing, new Set(jobs.keys())).finally(() => {
        this.pending = null
      })
    }
    return { pending: !!this.pending, failed }
  }

  async generate(batch, active) {
    const input = batch.map(([, data], i) => ({ id: 'N' + (i + 1), ...data }))
    const failed = new Set(batch.map(([key]) => key))
    try {
      const result = await this.manager.nameTasks(input)
      if (this.db.settings.autoTitles === false) return
      const saved = new Map(Object.entries(this.db.taskNames || {}))
      for (const [index, [key]] of batch.entries()) {
        const { id, title, goal } = input[index]
        const matches = result.filter((v) => v?.id === id)
        if (matches.length !== 1) continue
        const taskTitle = matches[0].taskTitle
        const sessionTitle = matches[0].sessionTitle || (goal ? taskTitle : title)
        if (!valid(taskTitle) || !valid(sessionTitle)) continue
        saved.delete(key)
        saved.set(key, { taskTitle: taskTitle.trim(), sessionTitle: sessionTitle.trim() })
        failed.delete(key)
        this.failures.delete(key)
      }
      if (failed.size < batch.length) {
        // Only discard inactive entries. Evicting a visible title would
        // generate a new billable request on the very next poll.
        for (const key of saved.keys()) {
          if (saved.size <= 512) break
          if (!active.has(key)) saved.delete(key)
        }
        this.db.taskNames = Object.fromEntries(saved)
        this.save()
      }
    } catch {
      // A naming failure must never fail a state request or mark chat offline.
      if (this.db.settings.autoTitles === false) return
    }
    for (const key of failed) {
      // Switching the chat manager never resets the naming retry budget.
      this.failures.set(key, { retry: this.failures.has(key) ? Infinity : Date.now() + 10 * 60000 })
    }
  }
}

import { createHash, randomUUID } from 'node:crypto'

const tools = new Set(['codex', 'antigravity', 'opencode'])
const toolOf = (row) => (row.tool === 'agy' ? 'antigravity' : row.tool)
const roles = { plan: '规划会话', work: '执行会话', watch: '已关联会话' }
const key = (hostId, id) => JSON.stringify([hostId, id])
const text = (value) =>
  String(value ?? '')
    .replace(/[\s\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 110)
const recent = (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0)
const internal = (row) =>
  row.parentAgent ||
  row.managerSession ||
  row.subagent ||
  row.conductor ||
  row.is_conductor ||
  ['manager', 'subagent', 'internal'].includes(row.historySource) ||
  ['manager', 'subagent', 'internal'].includes(row.source) ||
  /(?:^|[/\\])agent-deck-dispatch[/\\]manager(?:[/\\]|$)/.test(row.path || '')
const ended = (row) =>
  row.archived ||
  row.detached ||
  row.stale ||
  ['done', 'stopped', 'closed', 'exited', 'completed'].includes(row.status)
const bound = (row) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.conversationId) &&
  ((toolOf(row) === 'codex' && row.binding === 'codex-rollout') ||
    (toolOf(row) === 'antigravity' && row.binding === 'agy-presence'))

export function conversationTitle(value) {
  const title = text(value)
  return /^(?:(?:AGY|Codex)\s*·\s*(?:[a-f0-9]{8}|H\d+)|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|untitled|new (?:chat|conversation)|任务编号 T\d+，你是.*)$/i.test(
    title,
  )
    ? ''
    : title
}

function externalTitle(row) {
  return (
    text(row.note) ||
    conversationTitle(row.historyTitle) ||
    text(row.path?.split(/[/\\]/).filter(Boolean).at(-1)) ||
    text(row.tty) ||
    '终端任务'
  )
}

// Only a kernel/CLI-bound conversation on a known physical host survives
// terminal restarts. A local history row number or TTY can be reassigned.
function memberKey(host, row) {
  if (!host?.kind || !host.alias || !bound(row)) return
  const id = [host.kind, host.alias, toolOf(row), row.conversationId.toLowerCase()]
  return createHash('sha256').update(JSON.stringify(id)).digest('hex')
}

function externalChild(row, member) {
  return {
    id: row.id,
    hostId: row.hostId,
    role: 'external',
    external: true,
    title: conversationTitle(row.historyTitle) || text(row.note) || '未命名会话',
    tool: toolOf(row),
    status: 'connected',
    tty: row.tty,
    historyRef: row.historyRef,
    ...(member && { memberKey: member }),
  }
}

function matches(task, stage, row) {
  if (toolOf(stage) !== toolOf(row)) return false
  if (task.vscodeDirect) {
    const target = task.direct?.target
    return (
      !!target &&
      row.source === 'vscode' &&
      bound(row) &&
      stage.id === row.id &&
      target.id === row.id &&
      target.pid === row.pid &&
      target.conversationId === row.conversationId &&
      target.historyRef === row.historyRef &&
      target.path === row.path &&
      target.tty === row.tty
    )
  }
  if (stage.conversationId && row.conversationId && stage.conversationId !== row.conversationId) return false
  if (stage.id === row.id) return true
  if (row.source === 'tmux' && stage.tmuxName) return stage.tmuxName === row.tmuxName
  if (!bound(row)) return false
  // task.historyRef only means that excerpts were copied to a new task.
  // A resumedRef identifies an actual handoff of the same conversation.
  if (stage.conversationId) return stage.conversationId === row.conversationId
  return !!task.resumedRef && task.resumedRef === row.historyRef && stage === task.stages.at(-1)
}

function tracked(task, stages) {
  const terminals = []
  let title = text(task.title)
  for (const { stage, live } of stages) {
    if (live && task.resumedRef && /^AGY\s*·\s*H\d+$/i.test(title)) title = externalTitle(live)
    if (live && live.source !== 'tmux') {
      terminals.push(externalChild(live))
      continue
    }
    if (stage.id.startsWith('ext-') || (stage.finished && !live)) continue
    const role = Object.hasOwn(roles, stage.role) ? stage.role : 'work'
    terminals.push({
      id: stage.id,
      hostId: task.hostId,
      tool: toolOf(stage),
      external: false,
      role,
      title: conversationTitle(live?.historyTitle) || text(live?.note) || roles[role],
      status: live ? 'connected' : 'unknown',
      inventoryId: live?.id,
      tty: live?.tty,
      historyRef: live?.historyRef || (stage.conversationId ? task.resumedRef : undefined),
    })
  }
  return {
    id: task.id,
    taskId: task.id,
    title: title || task.id,
    hostId: task.hostId,
    path: task.path || '',
    tool: toolOf(task) || terminals.at(-1)?.tool || '',
    status: task.status,
    updated: task.updated || task.created || '',
    terminals,
  }
}

function automatic(row, member) {
  const terminal = externalChild(row, member)
  return {
    id: 'terminal:' + row.hostId + ':' + row.id,
    title: externalTitle(row),
    hostId: row.hostId,
    path: row.path || '',
    tool: terminal.tool,
    status: 'connected',
    updated: row.historyUpdated || row.startedAt || '',
    terminals: [terminal],
  }
}

function grouped(group, nodes) {
  const same = (field) => (nodes.every((n) => n[field] === nodes[0][field]) ? nodes[0][field] : '')
  return {
    id: 'group:' + group.id,
    groupId: group.id,
    title: group.title,
    hostId: same('hostId'),
    path: same('path'),
    tool: same('tool'),
    status: 'connected',
    updated: nodes[0].updated,
    terminals: nodes.flatMap((node) => node.terminals),
  }
}

// Derive the sidebar from a single inventory snapshot. No stage output,
// conversation text, model activity guesses or background work in this view.
export function buildTaskView({ db, terminals = [] }) {
  const hosts = new Map((db.hosts || []).map((h) => [h.id, h]))
  const scope = (id) => {
    const h = hosts.get(id)
    return h?.alias && h.kind ? key(h.kind, h.alias) : id
  }
  const live = new Map(),
    members = new Map(),
    counts = new Map()
  for (const row of terminals) {
    if (
      !row?.id ||
      !row.hostId ||
      row.status !== 'running' ||
      ended(row) ||
      internal(row) ||
      !tools.has(toolOf(row)) ||
      !['ssh', 'vscode', 'tmux'].includes(row.source)
    )
      continue
    const id = key(scope(row.hostId), row.id)
    if (live.has(id)) continue
    live.set(id, row)
    const member = memberKey(hosts.get(row.hostId), row)
    if (member) {
      members.set(row, member)
      counts.set(member, (counts.get(member) || 0) + 1)
    }
  }
  const tasks = (db.tasks || []).filter(
    (task) =>
      task?.id &&
      task.hostId &&
      !ended(task) &&
      !internal(task) &&
      (task.status !== 'error' || task.held) &&
      (!task.tool || tools.has(toolOf(task))),
  )
  const stages = new Map(),
    claims = new Map()
  for (const task of tasks) {
    const seen = new Set(),
      entries = []
    stages.set(task, entries)
    // The direct terminal is already known while taking the initial baseline
    // and awaiting its receipt. Show it under its task only once.
    const pendingTarget = task.vscodeDirect && !task.stages?.length && task.direct?.target
    for (const stage of pendingTarget ? [pendingTarget] : task.stages || []) {
      if (!stage?.id || seen.has(stage.id) || ended(stage) || internal(stage) || !tools.has(toolOf(stage)))
        continue
      seen.add(stage.id)
      const candidates = [...live.values()].filter(
        (r) => scope(r.hostId) === scope(task.hostId) && matches(task, stage, r),
      )
      const entry = { stage }
      entries.push(entry)
      if (candidates.length !== 1) continue
      const row = candidates[0]
      // A disputed match belongs to neither task. Never guess from the
      // working directory, display title, or recency.
      claims.set(row, claims.has(row) ? null : entry)
    }
  }
  for (const [row, entry] of claims) {
    if (entry) entry.live = row
  }
  const result = tasks
    .map((t) => tracked(t, stages.get(t)))
    // A watcher of an explicitly closed terminal has no further work.
    // Queue and review nodes still need user attention without a live pane.
    .filter((node) => node.status !== 'observing' || node.terminals.length)
    .sort(recent)
  const groups = db.taskGroups || []
  const owners = new Map()
  for (const group of groups) {
    for (const id of group.members) owners.set(id, owners.has(id) ? null : group)
  }
  const extra = [],
    collected = new Map()
  for (const row of live.values()) {
    if (claims.get(row)) continue
    const id = members.get(row)
    const available = counts.get(id) === 1 && !claims.has(row) ? id : undefined
    if (row.source === 'tmux') {
      // A user-created tmux pane can host a standalone CLI. Avoid duplicating
      // Deck panes or guessing around a tracked session of unknown ownership.
      if (!available || !row.tmuxName || /agent[-_]?deck/i.test(row.tmuxName) || row.deckSessionId) continue
      if (
        tasks.some(
          (task) =>
            scope(task.hostId) === scope(row.hostId) &&
            stages
              .get(task)
              .some(
                ({ stage }) =>
                  toolOf(stage) === toolOf(row) &&
                  ((!stage.tmuxName && !stage.conversationId) ||
                    stage.tmuxName === row.tmuxName ||
                    stage.conversationId === row.conversationId),
              ),
        )
      )
        continue
    }
    const node = automatic(row, available)
    const group = owners.get(available)
    if (!group) extra.push(node)
    else {
      if (!collected.has(group)) collected.set(group, [])
      collected.get(group).push(node)
    }
  }
  for (const [group, nodes] of collected) extra.push(grouped(group, nodes.sort(recent)))
  return result.concat(extra.sort(recent))
}

export function saveTaskGroup({ db, terminals, id, title, members, visible }) {
  const groups = db.taskGroups || []
  const previous = id ? groups.find((g) => g.id === id) : null
  if (id && !previous) throw Error('任务组已不存在，请刷新。')
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 80 || /[\x00-\x1f\x7f]/.test(title))
    throw Error('请填写 80 字以内的单行任务名。')
  if (
    !Array.isArray(members) ||
    members.some((v) => typeof v !== 'string') ||
    new Set(members).size !== members.length
  )
    throw Error('请选择不重复的终端。')
  if (visible !== undefined && (!Array.isArray(visible) || visible.some((v) => typeof v !== 'string')))
    throw Error('分组成员列表无效，请刷新。')
  const shown = visible && new Set(visible)
  const eligible = new Set(
    buildTaskView({ db, terminals })
      .flatMap((n) => n.terminals)
      .map((t) => t.memberKey)
      .filter(Boolean),
  )
  for (const member of members) {
    if (!eligible.has(member) && !previous?.members.includes(member))
      throw Error('终端已离线或身份无法核实，请刷新后重选。')
    if (groups.some((g) => g !== previous && g.members.includes(member)))
      throw Error('该终端已在其他任务组中，请先解除原分组。')
  }
  // Removing a member requires it to have been visible when editing began
  // and still identifiable at save time. A reconnect must not imply deletion.
  const retained = previous?.members.filter((m) => !eligible.has(m) || (shown && !shown.has(m))) || []
  const next = [...new Set([...members, ...retained])]
  if (!next.length) throw Error('请至少选择一个已绑定的终端。')
  const value = { id: previous?.id || randomUUID(), title: title.trim(), members: next }
  db.taskGroups = previous ? groups.map((g) => (g === previous ? value : g)) : [...groups, value]
  return { ok: true }
}

export function removeTaskGroup({ db, id }) {
  if (!db.taskGroups?.some((g) => g.id === id)) throw Error('任务组已不存在，请刷新。')
  db.taskGroups = db.taskGroups.filter((g) => g.id !== id)
  return { ok: true }
}

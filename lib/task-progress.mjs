import { stripVTControlCharacters } from 'node:util'
import { createHash } from 'node:crypto'
import { redact } from './history.mjs'
import { attentionFor, decisionKey, decisionQuestion } from './attention.mjs'
import { deliveryKey } from './delivery.mjs'

// The overview is plain text. Never copy a code block, a link target, or
// the part of a line that looks like a credential into this compact view.
function plain(value) {
  if (typeof value !== 'string') return ''
  if (/^\s*(?:任务编号 T\d+，你是|# 项目经理转交|Message Type:|<environment_context>)/i.test(value)) return ''
  return redact(stripVTControlCharacters(value.slice(0, 2048)).replace(/\p{Cf}/gu, ''))
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*(?:\)|$)/gm, '$1')
    .replace(/\b(?:https?|ftp):\/\/\S+/gi, ' ')
    .replace(/\b(?:DONE|PLAN|ASK|ENDASK|END)-[\w-]+/g, ' ')
    .replace(/完成标记[a-f0-9]{24}\s*$/g, ' ')
    .replace(/^(?:\s*(?:#{1,6}|[>*•-]|\d+[.)])\s+)+/gm, '')
    .replace(/[`*]|__|~~/g, '')
    .replace(
      /(?:[\w-]{0,96}(?:api[_-]?key|token|secret|passwd|password|cookie|authorization)|密码|密钥|令牌)["']?\s*[=:：].*|\b(?:Basic|Bearer)\s+\S+|\bAKIA[A-Z\d]{16}\b/gi,
      ' ',
    )
    .replace(/\[[^\]\n]{0,5}已隐藏\]/g, ' ')
    .replace(/(已创建 \S+ 会话) [a-f0-9]{8}\b/gi, '$1')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
}

const limit = (s) => {
  const chars = Array.from(s)
  return chars.length > 110 ? chars.slice(0, 109).join('').trimEnd() + '…' : s
}

function reason(task) {
  if (!task) return ''
  if (task.status === 'dispatchBlocked') return plain(task.dispatchIssue?.reason)
  if (task.status === 'reviewBlocked') return plain(task.audit?.reason)
  if (task.status === 'reviewing') return plain(task.events?.at(-1)?.text)
  if (task.status === 'executing' && task.audit?.state === 'fixing')
    return '第 ' + task.audit.repairs + ' 次返工 · ' + plain(task.audit.rounds.at(-1)?.summary)
  if (task.connectionError) return '无法更新进度 · ' + (plain(task.connectionError) || '请检查连接')
  if (task.status === 'error') return plain(task.error) || '任务已暂停，请核对原会话'
  if (task.status === 'review') {
    const plan = plain(task.plan)
    return '方案待确认' + (plan ? ' · ' + plan : '')
  }
  const question = decisionQuestion(task)
  if (question) return plain(question) || '有问题需要你决定，请查看原会话'
  if (task.linked && task.stages?.at(-1)?.status === 'error') return '关联会话报错，请核对最近输出'
  if (task.status === 'sending') return '正在提交追问，尚未确认送达'
  if (task.status === 'queued') return plain(task.events?.at(-1)?.text) || '等待工作目录可用'
  return ''
}

function verified(row, child) {
  if (
    !row?.conversationId ||
    !child.historyRef ||
    row.historyRef !== child.historyRef ||
    row.status !== 'running' ||
    row.stale ||
    row.detached ||
    row.archived ||
    row.parentAgent ||
    row.managerSession ||
    row.subagent ||
    row.conductor ||
    row.is_conductor ||
    ['manager', 'internal', 'subagent'].includes(row.historySource) ||
    !['vscode', 'ssh', 'tmux'].includes(row.source) ||
    (child.external ? row.hostId !== child.hostId : row.source !== 'tmux')
  )
    return false
  const tool = row.tool === 'agy' ? 'antigravity' : row.tool
  return (
    child.tool === tool &&
    ((tool === 'antigravity' && row.binding === 'agy-presence') ||
      (tool === 'codex' && row.binding === 'codex-rollout'))
  )
}

// Keep the original task, history and routing rows untouched. In particular,
// task.summary on a linked task can be a raw terminal capture, not a reply.
export function decorateProgress({ db, nodes, terminals, history, onTurn }) {
  const tasks = new Map(db.tasks.map((t) => [t.id, t]))
  const hosts = new Map(db.hosts.filter((h) => h.kind && h.alias).map((h) => [h.id, h.kind + ':' + h.alias]))
  const rows = new Map()
  for (const row of terminals) {
    const key = hosts.get(row.hostId) + '/' + row.id
    rows.set(key, rows.has(key) ? null : row)
  }
  for (const node of nodes) {
    const task = tasks.get(node.taskId)
    node.progress = limit(reason(task))
    if (node.progress) continue
    const stage = task?.stages?.at(-1)
    if (task?.vscodeDirect && !stage) {
      node.progress = '正在核实原会话，尚未投递'
      continue
    }
    const marker =
      !task?.linked && stage?.key ? (task.vscodeDirect ? '完成标记' : 'END-') + stage.key : ''
    const waiting = task?.status === 'waiting' || (task?.linked && stage?.status === 'waiting')
    let latest
    for (const child of node.terminals) {
      const origin = hosts.get(child.hostId)
      if (!origin || child.status !== 'connected') continue
      const id = child.external ? child.id : child.inventoryId
      const row = rows.get(origin + '/' + id)
      if (!verified(row, child)) continue
      let turn
      try {
        turn = history.progressTurn(origin, row, marker)
      } catch {
        // A missing or unavailable local index must not interrupt the dashboard.
        continue
      }
      if (!turn) continue
      const at = Date.parse(turn.at) || Date.parse(turn.updated) || 0
      // Managed sessions echo a per-request marker. Compare timestamps
      // only for older records with no request to match against.
      if (turn.currentStage === 0 || (!turn.currentStage && !task?.linked && at < Date.parse(stage?.at)))
        continue
      const text = turn.role === 'user' ? '尚未同步到最新请求的回复' : plain(turn.text)
      onTurn?.(node, child, { at, text, role: turn.role, count: row.historyCount })
      if (latest && (latest.at > at || (latest.at === at && latest.ref <= child.historyRef))) continue
      if (text) latest = { at, text, ref: child.historyRef, currentStage: turn.currentStage }
    }
    const event = task?.events?.at(-1)
    if (waiting && !latest) {
      node.progress = '尚未收到完整交付，请查看会话是否需要回复'
    } else if (
      !latest ||
      (!latest.currentStage && !waiting && !task?.linked && Date.parse(event?.at) > latest.at)
    ) {
      node.progress = limit(plain(event?.text))
    } else {
      const source = node.terminals.length > 1 ? latest.ref + ' · ' : ''
      node.progress = limit((waiting ? '请核对会话 · ' : '') + source + latest.text)
    }
  }
}

// Compare only evidence of progress. Display names, PIDs, polling times, model
// settings and raw terminal captures must not become cross-visit identifiers.
const revision = (...data) => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24)

export function decorateOverview({ db, nodes, terminals, history }) {
  const tasks = new Map(db.tasks.map((t) => [t.id, t]))
  const turns = new Map()
  decorateProgress({
    db,
    nodes,
    terminals,
    history,
    onTurn(node, child, turn) {
      if (!turns.has(node)) turns.set(node, [])
      turns.get(node).push(revision(child.memberKey || child.historyRef, turn.at, turn.count, turn.text))
      if (turn.at && !(Date.parse(node.updated) >= turn.at)) node.updated = new Date(turn.at).toISOString()
      // An external terminal has no authenticated wait protocol. Preserve
      // questions from *each* group member as hints, never as approvals.
      if (node.taskId || turn.role !== 'assistant' || !child.memberKey) return
      const question = turn.text.match(/(?:^|[。！？!?])\s*([^。！？!?]{2,180}[?？])$/u)?.[1]
      if (
        question &&
        /是否|需要|可以|确认|选择|哪|要不要|如何|希望|同意|吗|should |would you|do you|which /i.test(question)
      ) {
        node.questions ??= []
        node.questions.push({ ref: child.historyRef, text: limit(question) })
      }
    },
  })
  for (const node of nodes) {
    const t = tasks.get(node.taskId)
    node.questions?.sort((a, b) => a.ref.localeCompare(b.ref))
    node.attention = t ? attentionFor(t) : ''
    if (node.attention === 'decision' && t.status === 'waiting') {
      node.decisionKey = decisionKey(t)
      node.question = decisionQuestion(t)
    }
    node.trackKey = revision(node.groupId || node.taskId || node.terminals[0]?.memberKey || node.id)
    node.revision = revision(
      node.status,
      node.attention,
      node.decisionKey,
      node.progress,
      t?.events?.at(-1)?.at,
      turns.get(node)?.sort(),
    )
  }
  // Completed tasks leave the live tree. Include a compact, sanitized record
  // for the return brief, never an additional current task or dispatch target.
  return db.tasks
    .filter((t) => ['done', 'stopped'].includes(t.status) && !t.linked)
    .map((t) => ({
      taskId: t.id,
      trackKey: revision(t.id),
      updated: t.updated,
      status: t.status,
      ...(t.deliveryPending && { deliveryKey: deliveryKey(t) }),
      progress:
        t.audit?.state === 'outdated'
          ? plain(t.audit.reason)
          : t.status === 'done'
            ? limit(
                (t.audit?.state === 'passed' ? '审查通过 · ' + t.audit.selection.model + ' · ' : '') +
                  plain(t.summary),
              )
            : '已停止调度，原进程可能仍在运行',
      revision: revision(t.status, t.updated, t.stages?.at(-1)?.finished),
    }))
}

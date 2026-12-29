import { createHash } from 'node:crypto'
import { redact } from './history.mjs'
import { decisionKey } from './attention.mjs'
import { deliveryKey } from './delivery.mjs'

// Build a separate projection. New local fields, raw panes, credentials, history,
// CLI configuration and host aliases must not silently become remote API fields.
const pick = (v, keys) =>
  v &&
  Object.fromEntries(
    keys
      .split(' ')
      .filter((k) => v[k] === null || ['string', 'number', 'boolean'].includes(typeof v[k]))
      .map((k) => [k, typeof v[k] === 'string' ? redact(v[k]) : v[k]]),
  )
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const planKey = (t) =>
  t.status === 'review' && t.stages.at(-1)?.key && t.plan
    ? fingerprint([t.id, t.hostId, t.path, t.tool, t.stages.at(-1).key, t.plan])
    : ''
const selection = (v) =>
  v && {
    ...pick(v, 'model effort difficulty reason at'),
    quota: pick(v.quota, 'source fiveHour week'),
  }
function task(t) {
  const audit = t.audit
  return {
    ...pick(
      t,
      'id hostId path tool title goal status created updated acceptedAt error connectionError historyRef vscodeDirect workRole linked canFollow held',
    ),
    events: (t.events || []).slice(-30).map((e) => pick(e, 'at text')),
    dispatchIssue: pick(t.dispatchIssue, 'reason'),
    stages: t.stages.map((s) => ({
      ...pick(s, 'id role tool at last status result'),
      selection: selection(s.selection),
      ...(s === t.stages.at(-1) && planKey(t) && { key: planKey(t), result: redact(t.plan) }),
    })),
    ...(audit && {
      audit: {
        ...pick(audit, 'state repairs limit reason fileCount code'),
        selection: selection(audit.selection),
        rounds: (audit.rounds || []).map((r) => ({
          ...pick(r, 'summary verdict version'),
          selection: selection(r.selection),
          findings: (r.findings || []).map((f) => pick(f, 'file line issue fix')),
        })),
      },
    }),
  }
}
export function remoteState({ db, terminals, taskView, outcomes, manager, chatBusy, quotas, sideCounts }) {
  const entries = new Set(
    taskView.flatMap((n) => n.terminals.filter((c) => c.external).map((c) => [c.hostId, c.id].join('/'))),
  )
  const messages = db.messages.slice(-100).map((m) => pick(m, 'id at text taskId replyTo role'))
  const recent = [...outcomes].sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0))
  const shown = recent.filter((n, i) => n.deliveryKey || i < 12)
  const active = new Set([...taskView, ...shown].map((n) => n.taskId))
  const compact = (n) =>
    pick(
      n,
      'id taskId groupId hostId title updated tool path status progress attention decisionKey question trackKey revision deliveryKey',
    )
  return {
    hosts: db.hosts.map((h) => pick(h, 'id name kind health')),
    tasks: db.tasks.filter((t) => active.has(t.id)).map(task),
    messages,
    chatBusy,
    naming: {},
    settings: { manager: pick(db.settings.manager, 'provider account model effort') },
    managerStatus: pick(manager.status, 'ok model'),
    sideCounts: Object.fromEntries(
      messages.filter((m) => sideCounts[m.id]).map((m) => [m.id, sideCounts[m.id]]),
    ),
    taskView: taskView.map((n) => ({
      ...compact(n),
      terminals: n.terminals.map((c) =>
        pick(c, 'id hostId role external title tool status tty historyRef memberKey'),
      ),
      questions: n.questions?.map((q) => pick(q, 'ref text')),
    })),
    outcomes: shown.map(compact),
    terminals: terminals
      .filter((r) => entries.has([r.hostId, r.id].join('/')))
      .map((t) => pick(t, 'hostId id pid path tty source tool status external bridgeReady historyRef stale')),
    quotas: {
      accounts: quotas.accounts.map((q) => ({
        ...pick(
          q,
          'provider account period remaining resetAt weeklyRemaining weeklyResetAt updatedAt status groupName',
        ),
        groups: q.groups?.map((g) => pick(g, 'name remaining resetAt weeklyRemaining weeklyResetAt')),
      })),
    },
  }
}

function check(ok) {
  if (!ok) throw Object.assign(Error('请求或任务版本已变化，请刷新后核对。'), { status: 409 })
}
export function remoteSend(p) {
  const keys = [
    'text',
    'taskId',
    'reviewKey',
    'historyRef',
    'historyAction',
    'hostId',
    'terminalId',
    'terminalPath',
    'tool',
    'originalTerminal',
    'originalPid',
  ]
  for (const [k, v] of Object.entries(p)) {
    check(keys.includes(k) && (typeof v === 'string' || (k === 'originalPid' && Number.isSafeInteger(v))))
  }
  check(typeof p.text === 'string' && !!p.text.trim() && p.text.length <= 8000)
  check(!p.historyAction || ['ask', 'original'].includes(p.historyAction))
  return p
}

// Dedicated task buttons are rechecked against their displayed question,
// plan or report version before the preview and again before any action.
export function remoteAction(engine, op, p, guard) {
  check(['answerDecision', 'approve', 'acceptDelivery'].includes(op) && typeof p.id === 'string')
  const t = engine.task(p.id),
    stage = t.stages.at(-1),
    host = engine.host(t.hostId)
  const version = op === 'approve' ? planKey(t) : op === 'answerDecision' ? decisionKey(t) : deliveryKey(t)
  check(version && version === (op === 'approve' ? p.planKey : p.key))
  if (op === 'answerDecision') check(typeof p.text === 'string' && p.text.trim() && p.text.length <= 1000)
  guard({
    kind: op,
    taskId: t.id,
    hostName: host.name,
    hostId: t.hostId,
    path: t.path,
    tool: op === 'approve' ? t.tool : stage.tool,
    sessionId: stage.id,
    binding: fingerprint([version, host.kind, host.alias, stage.conversationId, t.direct?.target]),
  })
  if (op === 'answerDecision') return engine.answer(t, p.key, p.text, true)
  if (op === 'approve') return engine.approve(t)
  return engine.acceptDelivery(t, p.key)
}
